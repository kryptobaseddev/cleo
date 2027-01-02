// SPDX-License-Identifier: MIT
// Copyright (c) 2026 kryptobaseddev
//
//! Native read-only implementation of `cleo show <id>` (plus `--full` and
//! `--field <ptr>`), producing byte-identical LAFS JSON envelopes and scalar
//! pointer outputs to the TypeScript/Node CLI path.

use crate::ordered_json::{
    OrderedJson, extract_by_json_pointer, is_json_pointer, serialize_pointer_value,
};
use crate::session::{
    AncestorKind, ResolvedSession, detect_live_ancestor_anchor, resolve_session_readonly_with_hooks,
};
use crate::{ProjectStore, StoreError, utc_rfc3339_millis};
use rusqlite::{Connection, OptionalExtension};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::time::SystemTime;

/// Maximum numeric value allowed by `sanitizeTaskId`
/// (`packages/core/src/security/input-sanitization.ts`).
const MAX_TASK_ID_NUMBER: u64 = 999_999;

/// Known gate profiles (`GATE_PROFILES` in `packages/core/src/tasks/gate-notes.ts`).
const GATE_PROFILES: [&str; 4] = ["ops", "decision", "census", "audit"];

/// Fields kept on `data.task` under default MVI projection
/// (`MVI_FIELDS.task` union `MVI_TRUTH_FIELDS` in `mvi-projection.ts`).
const TASK_MVI_ALLOW: [&str; 10] = [
    "id",
    "title",
    "status",
    "priority",
    "parentId",
    "type",
    "kind",
    "scope",
    "relationCounts",
    "notePage",
];

/// Input parameters for a native `cleo show` execution.
#[derive(Debug, Clone)]
pub struct ShowRequest<'a> {
    /// Raw task ID argument supplied on the CLI (e.g. `"T15412"`, `"t123"`, `"123"`).
    pub raw_task_id: &'a str,
    /// Whether `--full` / `--verbose` was passed.
    pub full: bool,
    /// Optional RFC 6901 JSON Pointer supplied via `--field <ptr>`.
    pub field_pointer: Option<&'a str>,
    /// Display `meta.projectRoot` string (home-collapsed as `~/...`).
    pub project_root_display: Option<&'a str>,
    /// Absolute `.cleo` directory path (checked for legacy reconcile receipts).
    pub cleo_dir: &'a Path,
    /// Canonical linked git worktree root containing the caller's `cwd`, if
    /// any (`linkedWorktreeRootOf(process.cwd())`), used for `worktree:<path>`
    /// terminal-binding resolution.
    pub caller_worktree_root: Option<&'a Path>,
}

/// Output produced by a native `cleo show` execution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShowResponse {
    /// Process exit code (`0` on success / resolved field, `4` on not-found).
    pub exit_code: u8,
    /// Complete UTF-8 stdout bytes including trailing newline.
    pub stdout: String,
}

/// Raw row loaded from `main.tasks_tasks`.
struct TaskRow {
    id: String,
    title: String,
    description: Option<String>,
    status: String,
    priority: String,
    task_type: Option<String>,
    kind: String,
    scope: String,
    severity: Option<String>,
    parent_id: Option<String>,
    phase: Option<String>,
    size: Option<String>,
    position: Option<i64>,
    position_version: Option<i64>,
    labels_json: Option<String>,
    notes_json: Option<String>,
    acceptance_json: Option<String>,
    files_json: Option<String>,
    origin: Option<String>,
    blocked_by: Option<String>,
    epic_lifecycle: Option<String>,
    no_auto_complete: Option<i64>,
    created_at: String,
    updated_at: Option<String>,
    completed_at: Option<String>,
    cancelled_at: Option<String>,
    cancellation_reason: Option<String>,
    cancellation_kind: Option<String>,
    replaced_by: Option<String>,
    waiting_on: Option<String>,
    waiting_for: Option<String>,
    waiting_until: Option<String>,
    verification_json: Option<String>,
    pipeline_stage: Option<String>,
    claimed_by_session: Option<String>,
    claimed_by_agent: Option<String>,
    claimed_at: Option<String>,
    lease_expires_at: Option<String>,
    claim_epoch: i64,
}

struct RelationRow {
    related_to: String,
    relation_type: String,
    reason: Option<String>,
}

struct AcRow {
    id: String,
    ordinal: i64,
    text: String,
}

struct AttachmentEntry {
    attachment_id: String,
    kind: String,
    slug: Option<String>,
    doc_type: Option<String>,
}

struct ChildRollup {
    total: i64,
    done: i64,
    blocked: i64,
    active: i64,
}

struct LifecycleProgress {
    stages_completed: Vec<String>,
    stages_skipped: Vec<String>,
    current_stage: Option<String>,
}

/// Normalize and validate a CLI task ID identically to `sanitizeTaskId`.
///
/// Returns `Ok("T<digits>")` for valid inputs (`^[Tt]?(\d+)(?:_.*)?$` with
/// numeric value `<= 999999`), or `Err(StoreError::Unsupported)` so malformed
/// IDs fall back to Node's sanitizer error envelope.
///
/// # Errors
///
/// Returns `StoreError::Unsupported` when the ID fails format or range checks.
pub fn normalize_task_id(raw: &str) -> Result<String, StoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(StoreError::Unsupported("empty-task-id"));
    }
    let rest = trimmed
        .strip_prefix('T')
        .or_else(|| trimmed.strip_prefix('t'))
        .unwrap_or(trimmed);
    let digit_end = rest
        .bytes()
        .position(|b| !b.is_ascii_digit())
        .unwrap_or(rest.len());
    if digit_end == 0 {
        return Err(StoreError::Unsupported("invalid-task-id"));
    }
    let digits = &rest[..digit_end];
    let tail = &rest[digit_end..];
    if !tail.is_empty() && !tail.starts_with('_') {
        return Err(StoreError::Unsupported("invalid-task-id"));
    }
    let numeric: u64 = digits
        .parse()
        .map_err(|_| StoreError::Unsupported("invalid-task-id"))?;
    if numeric > MAX_TASK_ID_NUMBER {
        return Err(StoreError::Unsupported("task-id-too-large"));
    }
    Ok(format!("T{digits}"))
}

/// RAII guard for a single read-only `SQLite` transaction (`BEGIN DEFERRED`),
/// guaranteeing `ROLLBACK` on every exit path so every query in `execute_show`
/// observes one consistent WAL snapshot without leaking an open transaction.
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

/// Execute `cleo show` against an opened read-only `ProjectStore`.
///
/// Runs all queries inside ONE `BEGIN DEFERRED` read transaction, builds the
/// complete response in memory, and calls [`ProjectStore::verify_unchanged`]
/// before returning so any concurrent restore or DB/`-wal` swap discards the
/// result and falls back to Node before any stdout bytes are written.
///
/// # Errors
///
/// Returns `StoreError::Unsupported` whenever the request hits an edge case
/// owned by the Node pipeline (human format, runbook attachment, stale-gate
/// verification check, legacy reconcile receipt, held sync insert, unresolved
/// JSON pointer, session side effect, restore marker, or DB/WAL swap),
/// allowing the caller to fall back to Node before writing any bytes.
pub fn execute_show(
    store: &ProjectStore,
    req: &ShowRequest<'_>,
) -> Result<ShowResponse, StoreError> {
    execute_show_with_hooks(store, req, |k| std::env::var(k).ok(), || {})
}

/// Same as [`execute_show`], injecting an explicit environment reader for
/// deterministic, runner-independent tests.
///
/// # Errors
///
/// Same as [`execute_show`].
pub fn execute_show_with_env<FEnv>(
    store: &ProjectStore,
    req: &ShowRequest<'_>,
    get_env: FEnv,
) -> Result<ShowResponse, StoreError>
where
    FEnv: Fn(&str) -> Option<String>,
{
    execute_show_with_hooks(store, req, get_env, || {})
}

/// Same as [`execute_show_with_env`], invoking `after_read` strictly after the
/// read transaction completes and strictly before the post-read
/// [`ProjectStore::verify_unchanged`] restore-race check.
///
/// # Errors
///
/// Same as [`execute_show`].
pub fn execute_show_with_hooks<FEnv, FAfterRead>(
    store: &ProjectStore,
    req: &ShowRequest<'_>,
    get_env: FEnv,
    after_read: FAfterRead,
) -> Result<ShowResponse, StoreError>
where
    FEnv: Fn(&str) -> Option<String>,
    FAfterRead: FnOnce(),
{
    execute_show_with_all_hooks(store, req, get_env, detect_live_ancestor_anchor, after_read)
}

/// Same as [`execute_show_with_hooks`], also injecting the ancestor-anchor
/// classifier for deterministic unit tests of coarse terminal-binding guards.
///
/// # Errors
///
/// Same as [`execute_show`].
pub fn execute_show_with_all_hooks<FEnv, FAncestor, FAfterRead>(
    store: &ProjectStore,
    req: &ShowRequest<'_>,
    get_env: FEnv,
    detect_ancestor: FAncestor,
    after_read: FAfterRead,
) -> Result<ShowResponse, StoreError>
where
    FEnv: Fn(&str) -> Option<String>,
    FAncestor: Fn(bool) -> AncestorKind,
    FAfterRead: FnOnce(),
{
    if get_env("CLEO_FORMAT").as_deref() == Some("human") {
        return Err(StoreError::Unsupported("human-format"));
    }
    if let Some(ptr) = req.field_pointer
        && (ptr.is_empty() || !is_json_pointer(ptr))
    {
        return Err(StoreError::Unsupported("legacy-field-name"));
    }

    let task_id = normalize_task_id(req.raw_task_id)?;
    let now = SystemTime::now();
    let now_iso = utc_rfc3339_millis(now);
    let conn = store.connection();

    // Check legacy reconcile receipts (T13183): only bail to Node when a
    // reconciled receipt actually remaps THIS `task_id` as a `legacyId`.
    if has_matching_legacy_reconcile_receipt(req.cleo_dir, &task_id) {
        return Err(StoreError::Unsupported("legacy-reconcile-receipts"));
    }

    // Read every table inside ONE read transaction so the entire show response
    // reflects a single consistent SQLite snapshot.
    let tx = ReadTxGuard::begin(conn)?;

    let session = resolve_session_readonly_with_hooks(
        conn,
        now,
        &now_iso,
        req.caller_worktree_root,
        &get_env,
        &detect_ancestor,
    )?;

    let Some(row) = load_task_row(conn, &task_id)? else {
        // Check for a sync-held insert before reporting not-found (§3.5 Rule 5).
        if has_held_task_insert(conn)? {
            return Err(StoreError::Unsupported("sync-held-task"));
        }
        tx.finish();
        let response = build_not_found_response(&task_id, &session, &now_iso)?;
        after_read();
        store.verify_unchanged()?;
        return Ok(response);
    };

    // Node warns that another task had this number too (T16060).
    if has_held_task_insert(conn)? || was_renumbered(conn, &task_id)? {
        return Err(StoreError::Unsupported("sync-number-collision"));
    }
    if has_goal_moves(conn, &task_id)? {
        return Err(StoreError::Unsupported("goal-moves"));
    }

    let depends = load_dependencies(conn, &task_id)?;
    let relates = load_relations(conn, &task_id)?;
    let attachments = load_attachments(conn, &task_id)?;
    if attachments
        .iter()
        .any(|a| a.doc_type.as_deref() == Some("runbook"))
    {
        return Err(StoreError::Unsupported("runbook-attachment"));
    }

    let ac_rows = load_ac_rows(conn, &task_id)?;
    let child_rollup = load_child_rollup(conn, &task_id, &now_iso)?;
    let lifecycle_progress = load_lifecycle_progress(conn, &task_id)?;

    let verification = parse_verification(&row.verification_json);
    let derived_status = derive_status(&row, &now_iso);

    // T14037: if the task has a recorded passed gate with evidence and is not
    // done, Node runs offline `gateStaleness` (git/fs checks) to emit
    // `W_GATE_STALE`. Fall back to Node so those warnings are never skipped.
    if derived_status != "done" && has_recorded_pass(verification.as_ref()) {
        return Err(StoreError::Unsupported("stale-gate-check"));
    }

    let acceptance = parse_stored_acceptance(row.acceptance_json.as_deref())?;
    let labels = safe_parse_json_array(row.labels_json.as_deref());
    let notes = safe_parse_json_array(row.notes_json.as_deref());
    let files = safe_parse_json_array(row.files_json.as_deref());

    let dep_statuses = load_dep_statuses(conn, &depends, &now_iso)?;

    // All SQLite reads complete; release the read snapshot before serialization
    // and post-read restore-race verification.
    tx.finish();

    let full_task = build_task_record(
        &row,
        &derived_status,
        &depends,
        &relates,
        &files,
        &acceptance,
        &notes,
        &labels,
        &verification,
        child_rollup.total,
        attachments.len(),
    );

    let view = build_task_view(
        &row,
        &derived_status,
        &depends,
        &labels,
        verification.as_ref(),
        &child_rollup,
        &lifecycle_progress,
        &dep_statuses,
    );

    let attachments_json = build_attachments_json(&attachments);
    let full_ac_rows = build_ac_rows_json(&ac_rows, true);
    let full_data = build_show_data(
        &full_task.json,
        &view,
        &attachments_json,
        &full_ac_rows,
        None,
    );

    let mvi_task = project_task_mvi(&full_task);
    let (mvi_ac_rows, hoisted_ac_id_bytes) = project_ac_rows_mvi(&ac_rows);
    let mvi_data = build_show_data(
        &mvi_task,
        &view,
        &attachments_json,
        &mvi_ac_rows,
        hoisted_ac_id_bytes,
    );

    // Handle `--field <ptr>` (with T12108 transparent MVI -> full fallback).
    let response = if let Some(pointer) = req.field_pointer {
        let mut applied_mode = if req.full { "full" } else { "mvi" };
        let mut selected_data = if req.full { &full_data } else { &mvi_data };

        if !req.full
            && let Some(data_ptr) = pointer.strip_prefix("/data")
            && extract_by_json_pointer(&mvi_data, data_ptr).is_none()
            && extract_by_json_pointer(&full_data, data_ptr).is_some()
        {
            applied_mode = "full";
            selected_data = &full_data;
        }

        let pointer_envelope = build_pointer_envelope(selected_data, &session, applied_mode);
        let Some(resolved) = extract_by_json_pointer(&pointer_envelope, pointer) else {
            // Fall back to Node for output-contract `declaredAbsentValue` and
            // enriched `E_FIELD_NOT_FOUND` remediation pointers.
            return Err(StoreError::Unsupported("pointer-not-found"));
        };
        let mut rendered =
            serialize_pointer_value(resolved).map_err(|e| StoreError::Json(e.to_string()))?;
        rendered.push('\n');
        ShowResponse {
            exit_code: 0,
            stdout: rendered,
        }
    } else {
        let (projection_name, data) = if req.full {
            ("full", full_data)
        } else {
            ("mvi", mvi_data)
        };

        let envelope = build_success_envelope(
            data,
            &session,
            projection_name,
            &now_iso,
            req.project_root_display,
        );
        let mut json = envelope
            .to_compact_string()
            .map_err(|e| StoreError::Json(e.to_string()))?;
        json.push('\n');

        ShowResponse {
            exit_code: 0,
            stdout: json,
        }
    };

    // Optimistic read commit check: verify the restore marker is still absent
    // and neither `cleo.db` nor `-wal` changed inode before returning stdout.
    after_read();
    store.verify_unchanged()?;

    Ok(response)
}

fn has_matching_legacy_reconcile_receipt(cleo_dir: &Path, task_id: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(cleo_dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !name.starts_with("exodus-reconcile-") {
            continue;
        }
        let receipt_path = entry.path().join("reconcile-receipt.json");
        let Ok(raw) = std::fs::read_to_string(receipt_path) else {
            continue;
        };
        let Ok(receipt) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let outcome_ok = receipt.get("outcome").and_then(|v| v.as_str()) == Some("reconciled");
        let mode_ok = matches!(
            receipt.get("mode").and_then(|v| v.as_str()),
            Some("full" | "bare-strands")
        );
        if !outcome_ok || !mode_ok {
            continue;
        }
        if let Some(remaps) = receipt.get("remaps").and_then(|v| v.as_array())
            && remaps
                .iter()
                .any(|r| r.get("legacyId").and_then(|v| v.as_str()) == Some(task_id))
        {
            return true;
        }
    }
    false
}

fn has_held_task_insert(conn: &Connection) -> Result<bool, StoreError> {
    let table_exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = '_sync_row_undo' LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if table_exists.is_none() {
        return Ok(false);
    }
    let held: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM main._sync_row_undo WHERE tbl = 'tasks_tasks' AND held_at IS NOT NULL AND held_effect = 1 LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    Ok(held.is_some())
}

/// Whether a sync gave a task that was `task_id` a new number (T16060).
fn was_renumbered(conn: &Connection, task_id: &str) -> Result<bool, StoreError> {
    let table_exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'tasks_display_id_aliases' LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if table_exists.is_none() {
        return Ok(false);
    }
    let renumbered: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM main.tasks_display_id_aliases WHERE entity_table = 'tasks_tasks' AND reason = 'collision-remint' AND display_id = ?1 LIMIT 1",
            [task_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(renumbered.is_some())
}

/// Whether a goal for `task_id` was split or combined (T16624). Node shows those.
fn has_goal_moves(conn: &Connection, task_id: &str) -> Result<bool, StoreError> {
    let table_exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'tasks_goal' LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if table_exists.is_none() {
        return Ok(false);
    }
    let moved: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM main.tasks_goal
             WHERE (json_extract(run, '$.from') IS NOT NULL OR json_extract(run, '$.became') IS NOT NULL)
               AND EXISTS (SELECT 1 FROM json_each(goal_kind, '$.tasks') WHERE value = ?1)
             LIMIT 1",
            [task_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(moved.is_some())
}

fn load_task_row(conn: &Connection, task_id: &str) -> Result<Option<TaskRow>, StoreError> {
    let row = conn
        .query_row(
            "SELECT
                id, title, description, status, priority, type, role, scope, severity,
                parent_id, phase, size, position, position_version,
                labels_json, notes_json, acceptance_json, files_json,
                origin, blocked_by, epic_lifecycle, no_auto_complete,
                created_at, updated_at, completed_at, cancelled_at,
                cancellation_reason, cancellation_kind, replaced_by,
                waiting_on, waiting_for, waiting_until,
                verification_json, pipeline_stage,
                claimed_by_session, claimed_by_agent, claimed_at, lease_expires_at, claim_epoch
             FROM main.tasks_tasks
             WHERE id = ?1
             LIMIT 1",
            [task_id],
            |r| {
                Ok(TaskRow {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    description: r.get(2)?,
                    status: r.get(3)?,
                    priority: r.get(4)?,
                    task_type: r.get(5)?,
                    kind: r.get(6)?,
                    scope: r.get(7)?,
                    severity: r.get(8)?,
                    parent_id: r.get(9)?,
                    phase: r.get(10)?,
                    size: r.get(11)?,
                    position: r.get(12)?,
                    position_version: r.get(13)?,
                    labels_json: r.get(14)?,
                    notes_json: r.get(15)?,
                    acceptance_json: r.get(16)?,
                    files_json: r.get(17)?,
                    origin: r.get(18)?,
                    blocked_by: r.get(19)?,
                    epic_lifecycle: r.get(20)?,
                    no_auto_complete: r.get(21)?,
                    created_at: r.get(22)?,
                    updated_at: r.get(23)?,
                    completed_at: r.get(24)?,
                    cancelled_at: r.get(25)?,
                    cancellation_reason: r.get(26)?,
                    cancellation_kind: r.get(27)?,
                    replaced_by: r.get(28)?,
                    waiting_on: r.get(29)?,
                    waiting_for: r.get(30)?,
                    waiting_until: r.get(31)?,
                    verification_json: r.get(32)?,
                    pipeline_stage: r.get(33)?,
                    claimed_by_session: r.get(34)?,
                    claimed_by_agent: r.get(35)?,
                    claimed_at: r.get(36)?,
                    lease_expires_at: r.get(37)?,
                    claim_epoch: r.get(38)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

fn load_dependencies(conn: &Connection, task_id: &str) -> Result<Vec<String>, StoreError> {
    let mut stmt =
        conn.prepare("SELECT depends_on FROM main.tasks_task_dependencies WHERE task_id = ?1")?;
    let rows = stmt.query_map([task_id], |r| r.get::<_, String>(0))?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item?);
    }
    Ok(out)
}

fn load_relations(conn: &Connection, task_id: &str) -> Result<Vec<RelationRow>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT related_to, relation_type, reason
         FROM main.tasks_task_relations
         WHERE task_id = ?1",
    )?;
    let rows = stmt.query_map([task_id], |r| {
        Ok(RelationRow {
            related_to: r.get(0)?,
            relation_type: r.get(1)?,
            reason: r.get(2)?,
        })
    })?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item?);
    }
    Ok(out)
}

fn load_attachments(conn: &Connection, task_id: &str) -> Result<Vec<AttachmentEntry>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT a.id, a.attachment_json, a.slug, a.type
         FROM main.docs_attachment_refs r
         JOIN main.docs_attachments a ON a.id = r.attachment_id
         WHERE r.owner_type = 'task' AND r.owner_id = ?1",
    )?;
    let rows = stmt.query_map([task_id], |r| {
        let id: String = r.get(0)?;
        let json: String = r.get(1)?;
        let slug: Option<String> = r.get(2)?;
        let doc_type: Option<String> = r.get(3)?;
        Ok((id, json, slug, doc_type))
    })?;
    let mut out = Vec::new();
    for item in rows {
        let (id, json_str, slug, doc_type) = item?;
        let parsed = OrderedJson::parse(&json_str).map_err(|e| StoreError::Json(e.to_string()))?;
        let kind = parsed
            .get("kind")
            .and_then(OrderedJson::as_str)
            .ok_or_else(|| StoreError::Json("attachment_json missing kind".to_owned()))?
            .to_owned();
        out.push(AttachmentEntry {
            attachment_id: id,
            kind,
            slug,
            doc_type,
        });
    }
    Ok(out)
}

fn load_ac_rows(conn: &Connection, task_id: &str) -> Result<Vec<AcRow>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, ordinal, text
         FROM main.tasks_task_acceptance_criteria
         WHERE task_id = ?1
         ORDER BY task_id, ordinal",
    )?;
    let rows = stmt.query_map([task_id], |r| {
        Ok(AcRow {
            id: r.get(0)?,
            ordinal: r.get(1)?,
            text: r.get(2)?,
        })
    })?;
    let mut out = Vec::new();
    for item in rows {
        out.push(item?);
    }
    Ok(out)
}

fn load_child_rollup(
    conn: &Connection,
    task_id: &str,
    now_iso: &str,
) -> Result<ChildRollup, StoreError> {
    let row = conn
        .query_row(
            "SELECT
                COUNT(*) AS children_total,
                SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS children_done,
                SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS children_blocked,
                SUM(CASE WHEN (claimed_by_session IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at > ?2)
                              AND status IN ('pending', 'active') THEN 1 ELSE 0 END) AS children_active
             FROM main.tasks_tasks
             WHERE parent_id = ?1
               AND status != 'archived'",
            rusqlite::params![task_id, now_iso],
            |r| {
                Ok(ChildRollup {
                    total: r.get::<_, Option<i64>>(0)?.unwrap_or(0),
                    done: r.get::<_, Option<i64>>(1)?.unwrap_or(0),
                    blocked: r.get::<_, Option<i64>>(2)?.unwrap_or(0),
                    active: r.get::<_, Option<i64>>(3)?.unwrap_or(0),
                })
            },
        )?;
    Ok(row)
}

fn load_lifecycle_progress(
    conn: &Connection,
    task_id: &str,
) -> Result<LifecycleProgress, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, current_stage_id
         FROM main.tasks_lifecycle_pipelines
         WHERE task_id = ?1",
    )?;
    let pipelines: Vec<(String, Option<String>)> = stmt
        .query_map([task_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;

    let mut progress = LifecycleProgress {
        stages_completed: Vec::new(),
        stages_skipped: Vec::new(),
        current_stage: None,
    };
    if pipelines.is_empty() {
        return Ok(progress);
    }

    let current_stage_id = pipelines.last().and_then(|(_, cs)| cs.clone());
    let mut stage_id_to_name: HashMap<String, String> = HashMap::new();
    let mut stage_stmt = conn.prepare(
        "SELECT id, stage_name, status
         FROM main.tasks_lifecycle_stages
         WHERE pipeline_id = ?1",
    )?;

    for (pipeline_id, _) in &pipelines {
        let rows = stage_stmt.query_map([pipeline_id], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?;
        for item in rows {
            let (stage_id, stage_name, status) = item?;
            if let (Some(sid), Some(sname)) = (&stage_id, &stage_name) {
                stage_id_to_name.insert(sid.clone(), sname.clone());
            }
            if let (Some(sname), Some(st)) = (stage_name, status) {
                if st == "completed" {
                    progress.stages_completed.push(sname);
                } else if st == "skipped" {
                    progress.stages_skipped.push(sname);
                }
            }
        }
    }

    if let Some(cs_id) = current_stage_id {
        progress.current_stage = stage_id_to_name.get(&cs_id).cloned();
    }

    Ok(progress)
}

fn load_dep_statuses(
    conn: &Connection,
    depends: &[String],
    now_iso: &str,
) -> Result<HashMap<String, String>, StoreError> {
    let mut out = HashMap::new();
    if depends.is_empty() {
        return Ok(out);
    }
    let mut stmt = conn.prepare(
        "SELECT status, claimed_by_session, lease_expires_at
         FROM main.tasks_tasks
         WHERE id = ?1
         LIMIT 1",
    )?;
    for dep_id in depends {
        if out.contains_key(dep_id) {
            continue;
        }
        if let Some((status, claimed_by, lease_expires)) = stmt
            .query_row([dep_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .optional()?
        {
            let derived = derive_status_parts(
                &status,
                claimed_by.as_deref(),
                lease_expires.as_deref(),
                now_iso,
            );
            out.insert(dep_id.clone(), derived);
        }
    }
    Ok(out)
}

/// Derive live task status from stored status + claim lease (T14268).
fn derive_status(row: &TaskRow, now_iso: &str) -> String {
    derive_status_parts(
        &row.status,
        row.claimed_by_session.as_deref(),
        row.lease_expires_at.as_deref(),
        now_iso,
    )
}

fn derive_status_parts(
    stored: &str,
    claimed_by_session: Option<&str>,
    lease_expires_at: Option<&str>,
    now_iso: &str,
) -> String {
    if stored != "pending" && stored != "active" {
        return stored.to_owned();
    }
    let is_live = claimed_by_session.is_some_and(|s| !s.is_empty())
        && lease_expires_at.is_some_and(|exp| !exp.is_empty() && exp > now_iso);
    if is_live {
        "active".to_owned()
    } else {
        "pending".to_owned()
    }
}

/// Mirror `safeParseJsonArray` in `packages/core/src/store/parsers.ts`.
fn safe_parse_json_array(raw: Option<&str>) -> Option<OrderedJson> {
    let text = raw.filter(|s| !s.is_empty())?;
    let parsed = OrderedJson::parse(text).ok()?;
    if let OrderedJson::Array(ref items) = parsed
        && items.is_empty()
    {
        return None;
    }
    Some(parsed)
}

/// Mirror `readStoredAcceptance` in `packages/core/src/store/converters.ts`.
///
/// Plain non-blank string acceptance criteria are validated directly; any
/// structured `AcceptanceGate` object (valid or malformed) falls back to Node
/// so `isStoredAcceptanceGate` (`converters.ts:183`) remains the sole validator
/// and produces Node's exact error on malformed gates.
fn parse_stored_acceptance(raw: Option<&str>) -> Result<Option<OrderedJson>, StoreError> {
    let Some(text) = raw else {
        return Ok(None);
    };
    let parsed =
        OrderedJson::parse(text).map_err(|_| StoreError::Unsupported("invalid-acceptance-json"))?;
    let OrderedJson::Array(ref items) = parsed else {
        return Err(StoreError::Unsupported("invalid-acceptance-shape"));
    };
    for item in items {
        match item {
            OrderedJson::String(s) if !s.trim().is_empty() => {}
            OrderedJson::Object(_) => {
                return Err(StoreError::Unsupported("structured-acceptance-gate"));
            }
            _ => return Err(StoreError::Unsupported("invalid-acceptance-item")),
        }
    }
    Ok(Some(parsed))
}

fn parse_verification(raw: &Option<String>) -> Option<OrderedJson> {
    let text = raw.as_deref().filter(|s| !s.is_empty())?;
    OrderedJson::parse(text).ok()
}

/// Mirror `hasRecordedPass` in `packages/core/src/tasks/show.ts`.
fn has_recorded_pass(verification: Option<&OrderedJson>) -> bool {
    let Some(v) = verification else {
        return false;
    };
    let Some(gates) = v.get("gates").and_then(OrderedJson::as_object) else {
        return false;
    };
    let Some(evidence) = v.get("evidence").and_then(OrderedJson::as_object) else {
        return false;
    };
    let passed: HashSet<&str> = gates
        .iter()
        .filter_map(|(k, val)| (val.as_bool() == Some(true)).then_some(k.as_str()))
        .collect();
    evidence
        .iter()
        .any(|(k, val)| !matches!(val, OrderedJson::Null) && passed.contains(k.as_str()))
}

/// Internal representation of a `TaskRecord` preserving both serialized fields
/// and unconditionally-declared JS `undefined` keys (which appear with byte
/// count `0` in MVI `_withheld`).
struct TaskRecordWithUndefined {
    /// Ordered entries for `--full` JSON serialization (omitting `undefined`).
    json: OrderedJson,
    /// Ordered list of `(key, Option<OrderedJson>)` matching `Object.keys(record)`
    /// on the JS object returned by `taskToRecord` + `relationCounts`.
    all_own_keys: Vec<(String, Option<OrderedJson>)>,
}

#[allow(clippy::too_many_arguments)]
fn build_task_record(
    row: &TaskRow,
    derived_status: &str,
    depends: &[String],
    relates: &[RelationRow],
    files: &Option<OrderedJson>,
    acceptance: &Option<OrderedJson>,
    notes: &Option<OrderedJson>,
    labels: &Option<OrderedJson>,
    verification: &Option<OrderedJson>,
    children_count: i64,
    docs_count: usize,
) -> TaskRecordWithUndefined {
    let mut own: Vec<(String, Option<OrderedJson>)> = Vec::with_capacity(40);

    let push_val = |own: &mut Vec<(String, Option<OrderedJson>)>, k: &str, v: OrderedJson| {
        own.push((k.to_owned(), Some(v)));
    };
    let push_opt =
        |own: &mut Vec<(String, Option<OrderedJson>)>, k: &str, v: Option<OrderedJson>| {
            own.push((k.to_owned(), v));
        };
    let push_nullable_str =
        |own: &mut Vec<(String, Option<OrderedJson>)>, k: &str, v: Option<&str>| {
            let j = match v {
                Some(s) => OrderedJson::string(s),
                None => OrderedJson::Null,
            };
            own.push((k.to_owned(), Some(j)));
        };

    // Exact field order of `taskToRecord` (`packages/core/src/tasks/engine-converters.ts`).
    push_val(&mut own, "id", OrderedJson::string(&row.id));
    push_val(&mut own, "title", OrderedJson::string(&row.title));
    push_val(
        &mut own,
        "description",
        OrderedJson::string(row.description.as_deref().unwrap_or("")),
    );
    push_val(&mut own, "status", OrderedJson::string(derived_status));
    push_val(&mut own, "priority", OrderedJson::string(&row.priority));
    push_opt(
        &mut own,
        "type",
        row.task_type.as_deref().map(OrderedJson::string),
    );
    push_opt(
        &mut own,
        "phase",
        row.phase.as_deref().map(OrderedJson::string),
    );
    push_val(&mut own, "createdAt", OrderedJson::string(&row.created_at));
    push_nullable_str(&mut own, "updatedAt", row.updated_at.as_deref());
    push_nullable_str(&mut own, "completedAt", row.completed_at.as_deref());
    push_nullable_str(&mut own, "cancelledAt", row.cancelled_at.as_deref());
    push_opt(
        &mut own,
        "parentId",
        row.parent_id.as_deref().map(OrderedJson::string),
    );
    push_opt(&mut own, "position", row.position.map(OrderedJson::int));
    push_opt(
        &mut own,
        "positionVersion",
        row.position_version.map(OrderedJson::int),
    );
    push_opt(
        &mut own,
        "depends",
        if depends.is_empty() {
            None
        } else {
            Some(OrderedJson::Array(
                depends.iter().map(OrderedJson::string).collect(),
            ))
        },
    );

    let relates_arr = OrderedJson::Array(
        relates
            .iter()
            .map(|r| {
                let mut entries = vec![
                    ("taskId".to_owned(), OrderedJson::string(&r.related_to)),
                    ("type".to_owned(), OrderedJson::string(&r.relation_type)),
                ];
                if let Some(ref reason) = r.reason
                    && !reason.is_empty()
                {
                    entries.push(("reason".to_owned(), OrderedJson::string(reason)));
                }
                OrderedJson::Object(entries)
            })
            .collect(),
    );
    push_val(&mut own, "relates", relates_arr);
    push_opt(&mut own, "files", files.clone());
    push_opt(&mut own, "acceptance", acceptance.clone());
    push_opt(&mut own, "notes", notes.clone());
    push_opt(&mut own, "labels", labels.clone());
    push_nullable_str(&mut own, "size", row.size.as_deref());
    push_nullable_str(&mut own, "epicLifecycle", row.epic_lifecycle.as_deref());
    let no_auto = match row.no_auto_complete {
        Some(v) => OrderedJson::Bool(v != 0),
        None => OrderedJson::Null,
    };
    push_val(&mut own, "noAutoComplete", no_auto);
    push_val(
        &mut own,
        "verification",
        verification.clone().unwrap_or(OrderedJson::Null),
    );
    push_nullable_str(&mut own, "origin", row.origin.as_deref());
    push_opt(
        &mut own,
        "cancellationReason",
        row.cancellation_reason.as_deref().map(OrderedJson::string),
    );

    // Conditionally spread keys (only present as own properties when truthy).
    if let Some(ref ck) = row.cancellation_kind
        && !ck.is_empty()
    {
        push_val(&mut own, "cancellationKind", OrderedJson::string(ck));
    }
    if let Some(ref rb) = row.replaced_by
        && !rb.is_empty()
    {
        push_val(&mut own, "replacedBy", OrderedJson::string(rb));
    }
    if let Some(ref wo) = row.waiting_on
        && !wo.is_empty()
    {
        push_val(&mut own, "waitingOn", OrderedJson::string(wo));
    }
    if let Some(ref wf) = row.waiting_for
        && !wf.is_empty()
    {
        push_val(&mut own, "waitingFor", OrderedJson::string(wf));
    }
    if let Some(ref wu) = row.waiting_until
        && !wu.is_empty()
    {
        push_val(&mut own, "waitingUntil", OrderedJson::string(wu));
    }

    push_opt(
        &mut own,
        "blockedBy",
        row.blocked_by
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(|b| OrderedJson::Array(vec![OrderedJson::string(b)])),
    );
    push_nullable_str(&mut own, "pipelineStage", row.pipeline_stage.as_deref());
    push_nullable_str(&mut own, "kind", Some(row.kind.as_str()));
    push_nullable_str(&mut own, "scope", Some(row.scope.as_str()));
    push_nullable_str(&mut own, "severity", row.severity.as_deref());

    if let Some(ref claimed_session) = row.claimed_by_session
        && !claimed_session.is_empty()
    {
        let agent_val = match row.claimed_by_agent.as_deref() {
            Some(a) => OrderedJson::string(a),
            None => OrderedJson::Null,
        };
        let claim_obj = OrderedJson::Object(vec![
            ("sessionId".to_owned(), OrderedJson::string(claimed_session)),
            ("agentId".to_owned(), agent_val),
            (
                "claimedAt".to_owned(),
                OrderedJson::string(row.claimed_at.as_deref().unwrap_or("")),
            ),
            (
                "leaseExpiresAt".to_owned(),
                OrderedJson::string(row.lease_expires_at.as_deref().unwrap_or("")),
            ),
            ("epoch".to_owned(), OrderedJson::int(row.claim_epoch)),
        ]);
        push_val(&mut own, "claim", claim_obj);
    }

    // Assigned after `taskToRecord` by `taskToShowRecord`, so it is last.
    let rel_counts = OrderedJson::Object(vec![
        (
            "depends".to_owned(),
            OrderedJson::uint(depends.len() as u64),
        ),
        (
            "blockedBy".to_owned(),
            OrderedJson::uint(u64::from(
                row.blocked_by.as_deref().is_some_and(|s| !s.is_empty()),
            )),
        ),
        (
            "relates".to_owned(),
            OrderedJson::uint(relates.len() as u64),
        ),
        ("children".to_owned(), OrderedJson::int(children_count)),
        ("docs".to_owned(), OrderedJson::uint(docs_count as u64)),
    ]);
    push_val(&mut own, "relationCounts", rel_counts);

    let json_entries: Vec<(String, OrderedJson)> = own
        .iter()
        .filter_map(|(k, v)| v.as_ref().map(|val| (k.clone(), val.clone())))
        .collect();

    TaskRecordWithUndefined {
        json: OrderedJson::Object(json_entries),
        all_own_keys: own,
    }
}

/// Mirror `projectMvi(task, 'task')` in `packages/core/src/dispatch/mvi-projection.ts`.
fn project_task_mvi(full: &TaskRecordWithUndefined) -> OrderedJson {
    let mut picked: Vec<(String, OrderedJson)> = Vec::new();
    let mut withheld: BTreeMap<String, usize> = BTreeMap::new();

    for (key, value) in &full.all_own_keys {
        if TASK_MVI_ALLOW.contains(&key.as_str()) {
            if let Some(v) = value {
                picked.push((key.clone(), v.clone()));
            }
            continue;
        }
        let bytes = value
            .as_ref()
            .map_or(0, OrderedJson::projection_field_bytes);
        withheld.insert(key.clone(), bytes);
    }

    let mut out: Vec<(String, OrderedJson)> = Vec::with_capacity(picked.len() + 1);
    if let Some((_, id_val)) = picked.iter().find(|(k, _)| k == "id") {
        out.push(("id".to_owned(), id_val.clone()));
    }
    if !withheld.is_empty() {
        let withheld_entries: Vec<(String, OrderedJson)> = withheld
            .into_iter()
            .map(|(k, b)| (k, OrderedJson::uint(b as u64)))
            .collect();
        out.push((
            "_withheld".to_owned(),
            OrderedJson::Object(withheld_entries),
        ));
    }
    for (k, v) in picked {
        if k != "id" {
            out.push((k, v));
        }
    }
    OrderedJson::Object(out)
}

fn build_attachments_json(attachments: &[AttachmentEntry]) -> OrderedJson {
    OrderedJson::Array(
        attachments
            .iter()
            .map(|a| {
                let mut entries = vec![
                    (
                        "attachmentId".to_owned(),
                        OrderedJson::string(&a.attachment_id),
                    ),
                    ("kind".to_owned(), OrderedJson::string(&a.kind)),
                ];
                if let Some(ref slug) = a.slug {
                    entries.push(("slug".to_owned(), OrderedJson::string(slug)));
                }
                if let Some(ref doc_type) = a.doc_type {
                    entries.push(("type".to_owned(), OrderedJson::string(doc_type)));
                }
                OrderedJson::Object(entries)
            })
            .collect(),
    )
}

fn build_ac_rows_json(rows: &[AcRow], include_id: bool) -> Vec<OrderedJson> {
    rows.iter()
        .map(|r| {
            let mut entries = Vec::with_capacity(4);
            if include_id {
                entries.push(("id".to_owned(), OrderedJson::string(&r.id)));
            }
            entries.push((
                "alias".to_owned(),
                OrderedJson::string(format!("AC{}", r.ordinal)),
            ));
            entries.push(("ordinal".to_owned(), OrderedJson::int(r.ordinal)));
            entries.push(("text".to_owned(), OrderedJson::string(&r.text)));
            OrderedJson::Object(entries)
        })
        .collect()
}

fn project_ac_rows_mvi(rows: &[AcRow]) -> (Vec<OrderedJson>, Option<usize>) {
    if rows.is_empty() {
        return (Vec::new(), None);
    }
    let total_id_bytes: usize = rows.iter().map(|r| r.id.len()).sum();
    (build_ac_rows_json(rows, false), Some(total_id_bytes))
}

fn build_show_data(
    task: &OrderedJson,
    view: &OrderedJson,
    attachments: &OrderedJson,
    ac_rows: &[OrderedJson],
    hoisted_ac_id_bytes: Option<usize>,
) -> OrderedJson {
    let mut entries: Vec<(String, OrderedJson)> = Vec::with_capacity(5);
    if let Some(bytes) = hoisted_ac_id_bytes {
        entries.push((
            "_withheld".to_owned(),
            OrderedJson::Object(vec![(
                "acRows/*/id".to_owned(),
                OrderedJson::uint(bytes as u64),
            )]),
        ));
    }
    entries.push(("task".to_owned(), task.clone()));
    entries.push(("view".to_owned(), view.clone()));
    entries.push(("attachments".to_owned(), attachments.clone()));
    if !ac_rows.is_empty() {
        entries.push(("acRows".to_owned(), OrderedJson::Array(ac_rows.to_vec())));
    }
    OrderedJson::Object(entries)
}

/// Mirror `buildViewFromTask` in `packages/core/src/tasks/compute-task-view.ts`.
#[allow(clippy::too_many_arguments)]
fn build_task_view(
    row: &TaskRow,
    derived_status: &str,
    depends: &[String],
    labels: &Option<OrderedJson>,
    verification: Option<&OrderedJson>,
    child_rollup: &ChildRollup,
    lifecycle: &LifecycleProgress,
    dep_statuses: &HashMap<String, String>,
) -> OrderedJson {
    let is_terminal = matches!(derived_status, "done" | "cancelled" | "archived");

    let gates_obj = verification.and_then(|v| v.get("gates"));
    let gate_bool = |name: &str| {
        gates_obj
            .and_then(|g| g.get(name))
            .and_then(OrderedJson::as_bool)
            .unwrap_or(false)
    };
    let implemented = gate_bool("implemented");
    let tests_passed = gate_bool("testsPassed");
    let qa_passed = gate_bool("qaPassed");
    let documented = gates_obj
        .and_then(|g| g.get("documented"))
        .map(|v| v.as_bool() == Some(true));

    let mut gates_entries = vec![
        ("implemented".to_owned(), OrderedJson::Bool(implemented)),
        ("testsPassed".to_owned(), OrderedJson::Bool(tests_passed)),
        ("qaPassed".to_owned(), OrderedJson::Bool(qa_passed)),
    ];
    if let Some(doc) = documented {
        gates_entries.push(("documented".to_owned(), OrderedJson::Bool(doc)));
    }

    let unresolved_for_complete = depends.iter().any(|id| {
        !matches!(
            dep_statuses.get(id).map(String::as_str),
            Some("done" | "cancelled" | "archived")
        )
    });
    let ready_to_complete =
        !is_terminal && implemented && tests_passed && qa_passed && !unresolved_for_complete;

    let has_readiness_blockers = depends.iter().any(|id| {
        !matches!(
            dep_statuses.get(id).map(String::as_str),
            Some("done" | "archived")
        )
    });

    let next_action = if is_terminal {
        "already-complete"
    } else if has_readiness_blockers {
        "blocked-on-deps"
    } else if child_rollup.total - child_rollup.done > 0 {
        "awaiting-children"
    } else if !implemented || !tests_passed || !qa_passed {
        "verify"
    } else {
        let at_contribution = lifecycle
            .stages_completed
            .iter()
            .any(|s| s == "contribution")
            || lifecycle.current_stage.as_deref() == Some("contribution");
        if !at_contribution && row.task_type.as_deref() == Some("epic") {
            "advance-lifecycle"
        } else if derived_status == "pending" || derived_status == "active" {
            "spawn-worker"
        } else {
            "no-action"
        }
    };

    let gate_notes = compute_gate_notes(labels.as_ref(), verification);

    let mut entries = vec![
        ("id".to_owned(), OrderedJson::string(&row.id)),
        ("title".to_owned(), OrderedJson::string(&row.title)),
        ("status".to_owned(), OrderedJson::string(derived_status)),
        (
            "pipelineStage".to_owned(),
            match row.pipeline_stage.as_deref() {
                Some(s) => OrderedJson::string(s),
                None => OrderedJson::Null,
            },
        ),
        (
            "lifecycleProgress".to_owned(),
            OrderedJson::Object(vec![
                (
                    "stagesCompleted".to_owned(),
                    OrderedJson::Array(
                        lifecycle
                            .stages_completed
                            .iter()
                            .map(OrderedJson::string)
                            .collect(),
                    ),
                ),
                (
                    "stagesSkipped".to_owned(),
                    OrderedJson::Array(
                        lifecycle
                            .stages_skipped
                            .iter()
                            .map(OrderedJson::string)
                            .collect(),
                    ),
                ),
                (
                    "currentStage".to_owned(),
                    match lifecycle.current_stage.as_deref() {
                        Some(s) => OrderedJson::string(s),
                        None => OrderedJson::Null,
                    },
                ),
            ]),
        ),
        (
            "childRollup".to_owned(),
            OrderedJson::Object(vec![
                ("total".to_owned(), OrderedJson::int(child_rollup.total)),
                ("done".to_owned(), OrderedJson::int(child_rollup.done)),
                ("blocked".to_owned(), OrderedJson::int(child_rollup.blocked)),
                ("active".to_owned(), OrderedJson::int(child_rollup.active)),
            ]),
        ),
        ("gatesStatus".to_owned(), OrderedJson::Object(gates_entries)),
    ];

    if !gate_notes.is_empty() {
        entries.push(("gateNotes".to_owned(), OrderedJson::Object(gate_notes)));
    }
    entries.push((
        "readyToComplete".to_owned(),
        OrderedJson::Bool(ready_to_complete),
    ));
    entries.push(("nextAction".to_owned(), OrderedJson::string(next_action)));

    OrderedJson::Object(entries)
}

/// Mirror `gateNotesOf` (`profileGateNotes` merged with `describeGateNotes`).
fn compute_gate_notes(
    labels: Option<&OrderedJson>,
    verification: Option<&OrderedJson>,
) -> Vec<(String, OrderedJson)> {
    let mut notes: Vec<(String, OrderedJson)> = Vec::new();

    // 1. profileGateNotes
    let profile = labels.and_then(OrderedJson::as_array).and_then(|arr| {
        arr.iter().find_map(|item| {
            let s = item.as_str()?.trim();
            let name = s.strip_prefix("profile:")?;
            GATE_PROFILES.contains(&name).then_some(name)
        })
    });

    if let Some(prof) = profile
        && !has_implemented_code_evidence(verification)
    {
        let gates = verification.and_then(|v| v.get("gates"));
        for gate in ["testsPassed", "qaPassed"] {
            let passed = gates
                .and_then(|g| g.get(gate))
                .and_then(OrderedJson::as_bool)
                .unwrap_or(false);
            if !passed {
                notes.push((
                    gate.to_owned(),
                    OrderedJson::string(format!("not applicable (profile:{prof})")),
                ));
            }
        }
    }

    // 2. describeGateNotes (flaky tool runs on passed gates)
    if let Some(v) = verification
        && let Some(gates) = v.get("gates")
        && let Some(evidence) = v.get("evidence").and_then(OrderedJson::as_object)
    {
        for (gate, ev) in evidence {
            if gates.get(gate).and_then(OrderedJson::as_bool) != Some(true) {
                continue;
            }
            let Some(atoms) = ev.get("atoms").and_then(OrderedJson::as_array) else {
                continue;
            };
            let mut flaky: Vec<String> = Vec::new();
            for atom in atoms {
                if atom.get("kind").and_then(OrderedJson::as_str) == Some("tool")
                    && let Some(arr) = atom.get("flaky").and_then(OrderedJson::as_array)
                {
                    for f in arr {
                        if let Some(s) = f.as_str()
                            && !flaky.iter().any(|existing| existing == s)
                        {
                            flaky.push(s.to_owned());
                        }
                    }
                }
            }
            if !flaky.is_empty() {
                let note = OrderedJson::string(format!("passed (flaky: {})", flaky.join(", ")));
                if let Some((_, existing)) = notes.iter_mut().find(|(k, _)| k == gate) {
                    *existing = note;
                } else {
                    notes.push((gate.clone(), note));
                }
            }
        }
    }

    notes
}

fn has_implemented_code_evidence(verification: Option<&OrderedJson>) -> bool {
    let Some(atoms) = verification
        .and_then(|v| v.get("evidence"))
        .and_then(|e| e.get("implemented"))
        .and_then(|i| i.get("atoms"))
        .and_then(OrderedJson::as_array)
    else {
        return false;
    };
    for atom in atoms {
        match atom.get("kind").and_then(OrderedJson::as_str) {
            Some("commit" | "pr") => return true,
            Some("files") => {
                if let Some(files) = atom.get("files").and_then(OrderedJson::as_array) {
                    for f in files {
                        if let Some(path) = f.get("path").and_then(OrderedJson::as_str)
                            && !is_document_evidence_path(path)
                        {
                            return true;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    false
}

fn is_document_evidence_path(path: &str) -> bool {
    let p = path.strip_prefix("./").unwrap_or(path);
    if p.starts_with(".cleo/attachments/") || p.starts_with(".cleo/blobs/") {
        return true;
    }
    let lower = p.to_ascii_lowercase();
    if lower.ends_with(".md")
        || lower.ends_with(".mdx")
        || lower.ends_with(".rst")
        || lower.ends_with(".adoc")
    {
        return true;
    }
    let base = lower.rsplit('/').next().unwrap_or(&lower);
    matches!(
        base,
        "readme"
            | "readme.md"
            | "readme.mdx"
            | "readme.rst"
            | "readme.adoc"
            | "readme.txt"
            | "license"
            | "license.md"
            | "license.mdx"
            | "license.rst"
            | "license.adoc"
            | "license.txt"
            | "changelog"
            | "changelog.md"
            | "changelog.mdx"
            | "changelog.rst"
            | "changelog.adoc"
            | "changelog.txt"
    )
}

/// Build the in-memory envelope used for `--field <ptr>` resolution
/// (`buildEnvelopeForPointer` in `packages/cleo/src/cli/renderers/index.ts`).
fn build_pointer_envelope(
    data: &OrderedJson,
    session: &ResolvedSession,
    projection: &str,
) -> OrderedJson {
    let exec_id = session
        .execution_override
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let origin_id = session
        .origin_override
        .clone()
        .unwrap_or_else(|| exec_id.clone());

    let mut meta = Vec::new();
    if let Some(ref sid) = session.bound_session_id {
        meta.push(("sessionId".to_owned(), OrderedJson::string(sid)));
    }
    meta.push(("originSessionId".to_owned(), OrderedJson::string(origin_id)));
    meta.push((
        "executionSessionId".to_owned(),
        OrderedJson::string(exec_id),
    ));
    meta.push(("projection".to_owned(), OrderedJson::string(projection)));
    meta.push(("operation".to_owned(), OrderedJson::string("tasks.show")));

    OrderedJson::Object(vec![
        ("success".to_owned(), OrderedJson::Bool(true)),
        ("data".to_owned(), data.clone()),
        ("meta".to_owned(), OrderedJson::Object(meta)),
    ])
}

/// Build the canonical LAFS success envelope matching `formatSuccess` in
/// `packages/core/src/output.ts` byte-for-byte.
fn build_success_envelope(
    data: OrderedJson,
    session: &ResolvedSession,
    projection: &str,
    now_iso: &str,
    project_root_display: Option<&str>,
) -> OrderedJson {
    let exec_id = session
        .execution_override
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    // Matches `createCliMeta`: overrides extension's originSessionId with
    // `getCurrentOriginSessionId() ?? getCurrentSessionId() ?? executionSessionId`.
    let origin_id = session
        .origin_override
        .clone()
        .or_else(|| session.env_session_id.clone())
        .unwrap_or_else(|| exec_id.clone());

    let effective_session = session
        .env_session_id
        .as_deref()
        .or(session.bound_session_id.as_deref());

    let mut meta: Vec<(String, OrderedJson)> = Vec::with_capacity(9);
    if let Some(sid) = effective_session {
        meta.push(("sessionId".to_owned(), OrderedJson::string(sid)));
    }
    meta.push(("originSessionId".to_owned(), OrderedJson::string(origin_id)));
    meta.push((
        "executionSessionId".to_owned(),
        OrderedJson::string(exec_id),
    ));
    meta.push(("projection".to_owned(), OrderedJson::string(projection)));
    meta.push(("operation".to_owned(), OrderedJson::string("tasks.show")));
    meta.push((
        "requestId".to_owned(),
        OrderedJson::string(uuid::Uuid::new_v4().to_string()),
    ));
    meta.push(("duration_ms".to_owned(), OrderedJson::int(0)));
    meta.push(("timestamp".to_owned(), OrderedJson::string(now_iso)));
    if let Some(root) = project_root_display {
        meta.push(("projectRoot".to_owned(), OrderedJson::string(root)));
    }

    OrderedJson::Object(vec![
        ("success".to_owned(), OrderedJson::Bool(true)),
        ("data".to_owned(), data),
        ("meta".to_owned(), OrderedJson::Object(meta)),
    ])
}

/// Build the canonical LAFS not-found error envelope matching `cliError` in
/// `packages/cleo/src/cli/renderers/index.ts` byte-for-byte.
fn build_not_found_response(
    task_id: &str,
    session: &ResolvedSession,
    now_iso: &str,
) -> Result<ShowResponse, StoreError> {
    let exec_id = session
        .execution_override
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    // Matches `ensureRequestSessionLineage` on the error path (before
    // `session-resolver` populates `req.sessionId`).
    let origin_id = session
        .origin_override
        .clone()
        .unwrap_or_else(|| exec_id.clone());

    let error_obj = OrderedJson::Object(vec![
        ("code".to_owned(), OrderedJson::int(4)),
        (
            "message".to_owned(),
            OrderedJson::string(format!("Task not found: {task_id}")),
        ),
        (
            "codeName".to_owned(),
            OrderedJson::string("E_CLEO_NOT_FOUND"),
        ),
        ("retryable".to_owned(), OrderedJson::Bool(false)),
        (
            "fix".to_owned(),
            OrderedJson::string(format!(
                "Use 'cleo find \"{task_id}\"' to search for similar IDs"
            )),
        ),
        (
            "alternatives".to_owned(),
            OrderedJson::Array(vec![
                OrderedJson::Object(vec![
                    ("action".to_owned(), OrderedJson::string("Search for task")),
                    (
                        "command".to_owned(),
                        OrderedJson::string(format!("cleo find \"{task_id}\"")),
                    ),
                ]),
                OrderedJson::Object(vec![
                    ("action".to_owned(), OrderedJson::string("List all tasks")),
                    ("command".to_owned(), OrderedJson::string("cleo list")),
                ]),
            ]),
        ),
    ]);

    let mut meta: Vec<(String, OrderedJson)> = Vec::with_capacity(7);
    meta.push(("operation".to_owned(), OrderedJson::string("tasks.show")));
    meta.push((
        "requestId".to_owned(),
        OrderedJson::string(uuid::Uuid::new_v4().to_string()),
    ));
    meta.push(("duration_ms".to_owned(), OrderedJson::int(0)));
    meta.push(("timestamp".to_owned(), OrderedJson::string(now_iso)));
    if let Some(ref sid) = session.bound_session_id {
        meta.push(("sessionId".to_owned(), OrderedJson::string(sid)));
    }
    meta.push(("originSessionId".to_owned(), OrderedJson::string(origin_id)));
    meta.push((
        "executionSessionId".to_owned(),
        OrderedJson::string(exec_id),
    ));

    let envelope = OrderedJson::Object(vec![
        ("success".to_owned(), OrderedJson::Bool(false)),
        ("error".to_owned(), error_obj),
        ("meta".to_owned(), OrderedJson::Object(meta)),
    ]);

    let mut json = envelope
        .to_compact_string()
        .map_err(|e| StoreError::Json(e.to_string()))?;
    json.push('\n');

    Ok(ShowResponse {
        exit_code: 4,
        stdout: json,
    })
}
